/*
 * Copyright (c) 2016 CartoDB. All rights reserved.
 * Copying and using this code is allowed only according
 * to license terms, as given in https://cartodb.com/terms/
 */

#ifndef _MASSIF_MULTIVALHALLAOFFLINEROUTINGSERVICE_H_
#define _MASSIF_MULTIVALHALLAOFFLINEROUTINGSERVICE_H_

#if defined(_MASSIF_ROUTING_SUPPORT) && defined(_MASSIF_VALHALLA_ROUTING_SUPPORT) && defined(_MASSIF_OFFLINE_SUPPORT)

#include "core/Variant.h"
#include "routing/RoutingService.h"
#include "packagemanager/handlers/ValhallaRoutingPackageHandler.h"

#include <memory>
#include <mutex>
#include <string>

namespace sqlite3pp {
    class database;
}

namespace massif {

    /**
     * An offline routing service that uses Valhalla routing tiles.
     */
    class MultiValhallaOfflineRoutingService : public RoutingService {
    public:
        /**
         * Constructs a new MultiValhallaOfflineRoutingService instance.
         */
        explicit MultiValhallaOfflineRoutingService();
        virtual ~MultiValhallaOfflineRoutingService();

        /**
         * Returns the value of specified Valhalla configuration parameter.
         * @param param The name of the parameter. For example, "meili.auto.search_radius".
         * @return The value of the parameter. If the parameter does not exist, empty variant is returned.
         */
        Variant getConfigurationParameter(const std::string& param) const;
        /**
         * Sets the value of specified Valhalla configuration parameter.
         * @param param The name of the parameter. For example, "meili.auto.search_radius".
         * @param value The new value of the parameter.
         */
        void setConfigurationParameter(const std::string& param, const Variant& value);

        virtual std::string getProfile() const;
        virtual void setProfile(const std::string& profile);

        virtual std::shared_ptr<RouteMatchingResult> matchRoute(const std::shared_ptr<RouteMatchingRequest>& request) const;

        virtual std::shared_ptr<RoutingResult> calculateRoute(const std::shared_ptr<RoutingRequest>& request) const;

        /**
         * Walks the routing graph ahead of a position, along the road heading closest to the bearing.
         * @param lat Latitude of the position, in degrees.
         * @param lon Longitude of the position, in degrees.
         * @param bearing Direction of travel in degrees clockwise from north.
         * @param lengthMeters How far ahead to look.
         * @param profile The costing to test access with, for example "bicycle". Empty uses the service profile.
         * @return A JSON string: junctions ahead with the heading and per-mode enterability of each exit, and where the road ahead ends or becomes no-entry.
         */
        std::string lookAhead(double lat, double lon, double bearing, double lengthMeters, const std::string& profile) const;

        /**
         * Finds loops of a given length from a location, with Valhalla's round_trip action.
         * @param requestJson The body of a Valhalla /round_trip request: "locations" (the start, then the places the loop has to pass),
         * "round_trip" with "length" in kilometers and the optional "candidates", "length_tolerance", "seed", "elevation_gain", "heading",
         * "approach", "avoid_defects" and "max_overlap", and the usual "costing" and "costing_options". "costing" defaults to the service profile.
         * @return The raw Valhalla JSON: the best loop as "trip", the others as "alternates", each with a "round_trip" block.
         */
        std::string roundTrip(const std::string& requestJson) const;

        /**
         * Calculates a route from the body of a Valhalla /route request, as JSON: "locations", "costing", "costing_options", "exclude_locations".
         * "costing" defaults to the service profile.
         * @return The raw Valhalla JSON: "trip", with its legs and their encoded shapes.
         */
        std::string route(const std::string& requestJson) const;

        /**
         * Reads the road attributes along a shape, with Valhalla's trace_attributes action.
         * @param requestJson The body of a Valhalla /trace_attributes request: "shape" or "encoded_polyline", "shape_match" (edge_walk, map_snap or walk_or_snap),
         * "filters" for the attributes wanted, and the usual "costing" and "costing_options". "costing" defaults to the service profile.
         * @return The raw Valhalla JSON: "edges", with their attributes and the shape indices they cover.
         */
        std::string traceAttributes(const std::string& requestJson) const;

        /**
         * Adds a new database.
         * @param database The database file patht to be added.
         */
        void add(const std::string&  database);

        /**
         * Removes a database.
         * @param database The database file patht to be removed.
         * @return True if the  database was removed. False otherwise ( database was not found).
         */
        bool remove(const std::string&  database);

        void addLocale(const std::string& key, const std::string& json) const;
    private:
        void accessLocalPackages(const std::function<void(const std::map<std::string, std::shared_ptr<ValhallaRoutingPackageHandler> >&)>& callback) const;

        std::string _profile;
        Variant _configuration;
        mutable std::map<std::string, std::shared_ptr<ValhallaRoutingPackageHandler> > _packageHandlerCache;
        std::vector<std::string > _localDbs;
        mutable std::mutex _packageFileMutex; // guards all package file accesses
        mutable std::recursive_mutex _mutex; // guards all state
    };
    
}

#endif

#endif
